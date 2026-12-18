// Differential oracle for the installed Effect SDK and the actual OpenAI HTTP adapter.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const rejected = spawnSync(process.env.DERP || 'bin/derp', [
  'check', 'tests/effect/decision_paths_invalid.derp',
  ...['ai', 'http_client', 'websocket', 'tls', 'compress', 'persistence', 'sql', 'sqlite', 'postgres'].flatMap(lib => ['-I', 'libs/' + lib]),
], { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8' })
if (rejected.error) throw rejected.error
assert.equal(rejected.status, 1)
const pathDiagnostics = rejected.stderr + rejected.stdout
assert.match(pathDiagnostics, /error\[DL2008\]: Ambiguous image path key/)
assert.match(pathDiagnostics, /error\[DL2008\]: The selected field must hold an image/)

const args = process.argv.slice(2)
const dir = args.find((arg) => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const load = (name) => import(req.resolve(name))
const { Context, Effect, Layer, Redacted, Result, Schema, SchemaIssue, SchemaTransformation } = await load('effect')
const { Decision, DecisionModel, Model } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const { OpenAiClient, OpenAiDecisionModel } = await load('@effect/ai-openai')
const captures = { effect: [], derpl: [] }

function response(input) {
  const action = {
    type: 'choice',
    name: 'action',
    choice: 'increment',
    confidence: 0.93,
    probabilities: [
      { value: 'review', probability: 0.16 },
      { value: 'increment', probability: 0.67 },
      { value: 'noop', probability: 0.16 },
    ],
  }
  const risk = {
    type: 'score',
    name: 'risk',
    score: 0.75,
    confidence: 0.4,
    probabilities: [
      { value: 1, label: 'misleading', probability: 0.75 },
      { value: 0, label: 'ignored', probability: 0.25 },
    ],
  }
  const urgent = { type: 'predicate', name: 'urgent', probability: 0.7 }
  let answers = [urgent, risk, action]
  switch (input) {
    case 'veto':
      answers = [action, risk, { type: 'refusal', name: 'urgent' }]
      break
    case 'refuse':
      answers = [{ type: 'refusal', name: 'urgent' }, risk, { type: 'refusal', name: 'risk' }, risk, urgent]
      break
    case 'bad':
      action.probabilities.pop()
      risk.score = 1.1
      urgent.probability = -1
      break
    case 'drift':
      action.probabilities[2].probability = 0.1
      break
    case 'zero':
      for (const p of action.probabilities) p.probability = 0
      break
    case 'wrong':
      answers = [
        { ...risk, name: 'action' },
        { ...urgent, name: 'risk' },
        { ...action, name: 'urgent' },
      ]
      break
    case 'unknown':
      action.choice = 'not-registered'
      break
    case 'confidence':
      risk.confidence = -0.1
      action.confidence = 1.01
      break
    case 'missing':
      answers = []
      break
    case 'fractional':
      return { answers, usage: { input_tokens: 1.25 } }
    case 'malformed':
      delete action.confidence
      break
    case 'images':
      answers = [{ ...action, choice: 'noop' }, ...answers, { ...urgent, name: 'unused' }]
      break
  }
  return input === 'retry'
    ? { answers, usage: { input_tokens: 14, output_tokens: 2 } }
    : input === 'images'
      ? { answers, usage: { output_tokens: 4 } }
      : { answers }
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
function canonical(body) {
  if (typeof body.input === 'string') return body
  const parts = body.input[0].content
  assert.equal(parts.length, 5)
  const state = JSON.parse(parts[0].text)
  assert.equal(state.photos[0], state.photos[1])
  assert.notEqual(state.link, state.photos[0])
  let raw = JSON.stringify(body)
  for (const [i, id] of [state.photos[0], state.link].entries()) {
    assert.match(id, uuid)
    assert.equal(parts[2 * i + 1].text, 'Image ' + id + ':')
    raw = raw.replaceAll(id, 'img-' + i)
  }
  return JSON.parse(raw)
}
const server = createServer(async (req, res) => {
  const data = []
  for await (const chunk of req) data.push(chunk)
  const body = canonical(JSON.parse(Buffer.concat(data)))
  const [, sdk, path] = req.url.split('/')
  assert.equal(req.method, 'POST')
  assert.equal(path, 'decisions')
  assert.equal(req.headers.authorization, 'Bearer fixture')
  captures[sdk].push(body)
  if (body.input === 'retry' && captures[sdk].length === 1) {
    res.writeHead(429, { 'content-type': 'application/json' })
    return res.end(
      JSON.stringify({ error: { code: 'rate_limit_exceeded', type: 'rate_limit_error', message: 'retry' } }),
    )
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(response(typeof body.input === 'string' ? body.input : 'images')))
})
const decisions = {
  action: Decision.classify({
    instructions: { route: true },
    criteria: { increment: { by: 1 }, noop: null, review: 'Review' },
  }),
  risk: Decision.rate({ instructions: 'risk?', criteria: ['low', { label: 'high', description: ['high'] }] }),
  urgent: Decision.probability({ instructions: 'urgent?', criteria: { false: ['later'], true: { when: 'now' } } }),
}
const text = Decision.make({ input: Schema.String, decisions })
const images = Schema.Struct({ ticket: Schema.Number, photos: Schema.Array(Decision.Image), link: Decision.Image })
const photo = { mediaType: 'image/png', data: new Uint8Array([1, 2]) }
const screen = {
  ticket: 4,
  photos: [photo, { mediaType: 'image/png', data: 'AQI=' }],
  link: { mediaType: 'image/png', data: new URL('data:image/png;base64,AwQ=') },
}
const target = Decision.locate({ image: 'photos[1]', instructions: 'find' })
const view = Decision.make({ input: images, decisions: { target } })
const summarize = (r) => ({
  ...(r.answers ??
    Object.fromEntries(
      Object.entries(r.outcomes).map(([k, v]) => [k, Result.isSuccess(v) ? v.success : v.failure]),
    )),
  id: r.id,
  modelId: r.modelId,
  metadata: r.metadata,
  inputTokens: r.usage.inputTokens,
  outputTokens: r.usage.outputTokens,
})
const expected = {}
const settled = DecisionModel.decideSettled
const strict = DecisionModel.decide
const expectError = (operation, tag) =>
  Effect.map(Effect.flip(operation), (error) => assert.equal(error.reason._tag, tag))

// The root issue is the real strict exception. The remaining issues are the
// per-key outcomes of the identical settled call, in declaration order.
const diagnostics = (operation, tag, results = {}, key) =>
  Effect.map(Effect.flip(operation), ({ module, method, reason }) => {
    if (key) expected[key] = { module, method, reason: reason._tag, description: reason.description, retryable: reason.isRetryable }
    assert.equal(reason._tag, tag)
    return [
      { path: '$', code: tag, message: reason.description },
      ...Object.entries(results)
        .filter(([, outcome]) => outcome?._tag === 'Unanswered')
        .map(([path, outcome]) => ({ path, code: outcome.reason, message: outcome.description })),
    ]
  })

const ReviewPolicy = Context.Service('ReviewPolicy')
const forAccount = (operation, base, minimum) => Effect.provideService(operation, ReviewPolicy, { base, minimum })
const invalid = message => Effect.fail(new SchemaIssue.InvalidValue({ message }))
const reviewInput = Schema.Struct({
  caseId: Schema.Int, comment: Schema.Undefined, pages: Schema.Tuple([Decision.Image, Schema.Int, Decision.Image]),
}).pipe(Schema.decodeTo(Schema.Int, SchemaTransformation.transformEffect({
  decode: state => Effect.map(ReviewPolicy, p => state.caseId + p.base),
  encode: ticket => Effect.flatMap(ReviewPolicy, p => ticket <= p.base
    ? invalid('Ticket is outside the account')
    : Effect.succeed({ caseId: ticket - p.base, comment: undefined, pages: [photo, 42, photo] })),
})))
const review = Decision.make({
  input: reviewInput,
  decisions: {
    urgent: Decision.probability({ instructions: 'Expedite?' }),
    stamp: Decision.locate({ instructions: 'Find the stamp', image: 'pages[2]' }),
  },
})
const box = { left: 0.1, top: 0.2, right: 0.8, bottom: 0.9 }
// DecisionModel validates the answer record. Application decoding is a
// separate schema operation and can use a different policy for the same reply.
const reviewAnswers = Schema.Struct({
  urgent: Schema.Struct({ probability: Schema.Number }),
  stamp: Schema.Struct({
    box: Schema.Struct({ left: Schema.Number, top: Schema.Number, right: Schema.Number, bottom: Schema.Number }),
    confidence: Schema.optional(Schema.Number),
  }),
}).pipe(Schema.decodeTo(Schema.Boolean, SchemaTransformation.transformEffect({
  decode: answers => Effect.flatMap(ReviewPolicy, p => p.minimum > 1
    ? invalid('Invalid threshold') : Effect.succeed(answers.urgent.probability >= p.minimum)),
  encode: () => invalid('A threshold decision cannot reconstruct the original answers'),
})))
let deskCalls = 0
const desk = Layer.effect(DecisionModel.DecisionModel, DecisionModel.make({
  supportsImages: true,
  supportsLocate: true,
  decide: ({ state, decisions, images }) => {
    deskCalls++
    assert.deepEqual(Object.keys(decisions), ['urgent', 'stamp'])
    assert.equal(images.length, 1)
    assert.deepEqual(images[0].path, ['pages', 0])
    assert.equal(images[0].image.data, 'AQI=')
    assert.deepEqual(state, { caseId: state.caseId, comment: null, pages: [images[0].reference, 42, images[0].reference] })
    return Effect.succeed({
      answers: {
        urgent: { _tag: 'Probability', probability: 0.75 },
        stamp: state.caseId === 7 ? { _tag: 'Locate', box } : { _tag: 'Refusal' },
      },
      metadata: { caseId: state.caseId },
      usage: { inputTokens: 11 },
    })
  },
}))
await Effect.runPromise(Effect.gen(function* () {
  for (const call of [strict, settled]) {
    yield* expectError(forAccount(call(review, { input: 99 }), 100, 0.7), 'InvalidUserInputError')
  }
  assert.equal(deskCalls, 0)
  const reply = yield* forAccount(strict(review, { input: 107 }), 100, 0.7)
  expected.review = summarize(reply)
  const decode = Schema.decodeUnknownEffect(reviewAnswers)(reply.answers)
  expected.expedite = yield* forAccount(decode, 100, 0.7)
  expected.escalate = yield* forAccount(decode, 101, 0.8)
  expected.reviewPartial = summarize(yield* forAccount(settled(review, { input: 107 }), 101, 0.8))
  expected.reviewFailure = yield* diagnostics(
    forAccount(strict(review, { input: 107 }), 101, 0.8), 'ContentPolicyError', expected.reviewPartial,
  )
  assert.ok(Result.isFailure(yield* Effect.result(forAccount(decode, 100, 1.5))))
  expected.deskCalls = deskCalls
}).pipe(Effect.provide(desk)))
await Effect.runPromise(
  Effect.gen(function* () {
    const spans = []
    const model = yield* DecisionModel.make({
      supportsImages: true,
      supportsLocate: true,
      decide: ({ state, images }) => {
        assert.equal(images.length, 2)
        assert.deepEqual(images[0].path, ['photos', 0])
        assert.equal(state.photos[1], images[0].reference)
        assert.equal(state.photos[0], images[0].reference)
        return Effect.map(Effect.currentSpan, span => {
          spans.push(span)
          return {
            id: 'a',
            modelId: 'v1',
            metadata: { cost: 4, review: { codes: [null, true, 3] } },
            usage: { inputTokens: 8.25, outputTokens: -0.5 },
            answers: {
              target: { _tag: 'Locate', box: { left: 0.1, top: 0.2, right: 1, bottom: 0.7 }, confidence: 0.6 },
              edge: { _tag: 'Locate', box: { left: -1, top: 0, right: 0.1, bottom: 1 }, confidence: -1 },
              crossed: { _tag: 'Locate', box: { left: 0.8, top: 0, right: 0.1, bottom: 1 } },
              missingDist: { _tag: 'Classify', label: 'a' },
              invalid: { _tag: 'Classify', label: 'unknown' },
              tie: { _tag: 'Rate', rating: 0.5, probabilities: { a: 0.5, b: 0.5 } },
              wrong: { _tag: 'Rate', rating: 1 },
              p: { _tag: 'Probability', probability: 0.5 },
              winner: { _tag: 'Classify', label: 'b', confidence: 0.8, probabilities: { a: 0.7, b: 0.3 } },
              off: { _tag: 'Classify', label: 'a', probabilities: { a: 0.74, b: 0.25 } },
            },
          }
        })
      },
    })
    const classify = Decision.classify({ instructions: 'find', criteria: { a: null, b: null } })
    const p = Decision.probability({ instructions: 'find' })
    const def = Decision.make({
      input: images,
      decisions: {
        target,
        edge: Decision.locate({ image: 'link', instructions: 'find' }),
        crossed: Decision.locate({ image: 'link', instructions: 'find' }),
        missingDist: classify,
        invalid: classify,
        tie: Decision.rate({ instructions: 'find', criteria: ['a', 'b'] }),
        wrong: p,
        p,
        winner: classify,
        off: classify,
      },
    })
    expected.custom = summarize(yield* model.decideSettled(def, { input: screen }))
    expected.customFailure = yield* diagnostics(model.decide(def, { input: screen }), 'InvalidOutputError', expected.custom, 'customDiagnostic')
    assert.deepEqual(spans.map(span => [span.name, span.status.exit._tag]), [
      ['DecisionModel.decideSettled', 'Success'], ['DecisionModel.decide', 'Failure']
    ])
    const disabled = yield* DecisionModel.make({ decide: () => assert.fail('unsupported images reached inference') })
    expected.noImages = yield* diagnostics(disabled.decide(def, { input: screen }), 'InvalidUserInputError')
    expected.absent = yield* diagnostics(
      model.decideSettled(
        Decision.make({
          input: images,
          decisions: { target: Decision.locate({ image: 'photos[2]', instructions: 'find' }) },
        }),
        { input: screen },
      ),
      'InvalidUserInputError', {}, 'absentDiagnostic',
    )
  }),
)
// The marker is recognized only for an exact object. A URL is keyed by its
// normalized href. A duplicate path is still a valid lookup for locate.
await Effect.runPromise(Effect.gen(function* () {
  const parent = yield* Effect.currentSpan
  let child
  const reader = yield* DecisionModel.make({
    supportsImages: true, supportsLocate: true,
    decide: ({ state, images, decisions }) => Effect.map(Effect.currentSpan, span => {
      child = span
      assert.equal(images.length, 2)
      assert.deepEqual(images[0].path, ['pages', 0])
      assert.deepEqual(state.pages, [images[0].reference, images[0].reference])
      assert.deepEqual(decisions.clear.instructions, ['legible'])
      assert.ok(images[0].image.data instanceof URL)
      return {
        id: '', modelId: 'reader', usage: {},
        metadata: { url: images[0].image.data.href, bytes: images[1].image.data, note: state.note[Decision.ImageKey].caption },
        answers: {
          stamp: { _tag: 'Locate', box: { left: 0, top: 0, right: 1, bottom: 1 }, confidence: 0 },
          clear: { _tag: 'Probability', probability: 1 },
        },
      }
    }),
  })
  const catalog = Decision.make({
    input: Schema.Struct({ pages: Schema.Array(Schema.NullOr(Decision.Image)), small: Decision.Image, note: Schema.Json }),
    decisions: {
      stamp: Decision.locate({ instructions: 'stamp?', image: 'pages[1]' }),
      clear: Decision.probability({ instructions: ['legible'] }),
    },
  })
  const pages = ['HTTPS://BÜCHER.INVALID:443/x/%2E%2E/p a#f g', 'https://xn--bcher-kva.invalid/p%20a#f%20g']
    .map(url => ({ mediaType: 'image/png', data: new URL(url) }))
  expected.catalog = summarize(yield* reader.decide(catalog, { input: {
    pages, small: { mediaType: 'image/png', data: new Uint8Array([0, 255, 10]) },
    note: { [Decision.ImageKey]: { mediaType: 'image/png', base64: 'extra', caption: 'ordinary JSON' } },
  } }))
  assert.equal(child.parent.value.spanId, parent.spanId)
  assert.equal(child.name, 'DecisionModel.decide')
  assert.equal(child.status.exit._tag, 'Success')
  assert.equal((yield* Effect.currentSpan).spanId, parent.spanId)
  yield* diagnostics(reader.decide(catalog, { input: {
    pages: [pages[0], null], small: { mediaType: 'image/png', data: '' }, note: null,
  } }), 'InvalidUserInputError', {}, 'nullableDiagnostic')
}).pipe(Effect.withSpan('catalog')))
expected.definitions = [
  () => Decision.rate({ criteria: ['only'], instructions: 'rate' }),
  () => Decision.classify({ criteria: { only: null }, instructions: 'choose' }),
  () => Decision.rate({ criteria: ['same', 'same'], instructions: 'rate' }),
  () => Decision.make({ input: Schema.String, decisions: {} }),
].map(make => {
  let message
  assert.throws(make, error => { message = error.message; return error instanceof Error })
  return message
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const client = OpenAiClient.layer({ apiUrl: origin + '/effect', apiKey: Redacted.make('fixture') }).pipe(
    Layer.provide(FetchHttpClient.layer),
  )
  const layer = OpenAiDecisionModel.model('gpt-6-luna').pipe(Layer.provide(client))
  await Effect.runPromise(
    Effect.gen(function* () {
      expected.retry = summarize(
        yield* strict(text, { input: 'retry' }).pipe(
          Effect.retry({ times: 1, while: (e) => e.reason._tag === 'RateLimitError' }),
        ),
      )
      const action = expected.retry.action
      expected.projected = action.probabilities.increment
      const tools = { increment: ({ x }) => x + 1 }
      if (action.probabilities[action.label] >= 0.6) expected.toolResult = tools[action.label]({ x: 2 })
      expected.refuse = summarize(yield* settled(text, { input: 'refuse' }))
      expected.refused = yield* diagnostics(strict(text, { input: 'refuse' }), 'ContentPolicyError', expected.refuse, 'refusedDiagnostic')
      for (const input of ['veto', 'bad', 'drift', 'zero', 'wrong', 'unknown', 'confidence', 'missing'])
        expected[input] = summarize(yield* settled(text, { input }))
      expected.badFailure = yield* diagnostics(strict(text, { input: 'bad' }), 'InvalidOutputError', expected.bad, 'badDiagnostic')
      const malformed = yield* Effect.flip(settled(text, { input: 'malformed' }))
      assert.equal(malformed.reason._tag, 'InvalidResponseError')
      yield* expectError(settled(text, { input: 'fractional' }), 'InvalidResponseError')
      expected.images = summarize(yield* strict(Decision.make({ input: images, decisions }), { input: screen }))
      expected.remote = yield* diagnostics(
        settled(Decision.make({ input: Decision.Image, decisions }), {
          input: { mediaType: 'image/png', data: new URL('https://example.invalid/a.png') },
        }),
        'InvalidUserInputError', {}, 'remoteDiagnostic',
      )
      expected.unsupported = yield* diagnostics(strict(view, { input: screen }), 'InvalidUserInputError', {}, 'unsupportedDiagnostic')
    }).pipe(Effect.provide(layer)),
  )
  const descriptor = OpenAiDecisionModel.model('unlisted-model')
  assert.equal(descriptor.provider, 'openai')
  const selected = await Effect.runPromise(descriptor.captureRequirements.pipe(Effect.provide(client)))
  await Effect.runPromise(Effect.gen(function* () {
    assert.equal(yield* Model.ProviderName, 'openai')
    assert.equal(yield* Model.ModelName, 'unlisted-model')
    expected.layered = summarize(yield* strict(text, { input: 'layer' }))
  }).pipe(Effect.provide(selected)))
  const decisionsOnly = OpenAiDecisionModel.layer({ model: 'unlisted-model' }).pipe(Layer.provide(client))
  await Effect.runPromise(Effect.gen(function* () {
    yield* diagnostics(strict(text, { input: 'refuse' }), 'ContentPolicyError', {}, 'layerRefusal')
    yield* expectError(settled(text, { input: 'malformed' }), 'InvalidResponseError')
  }).pipe(Effect.provide(decisionsOnly)))
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-decision-miri' : 'target/ai-decision'
  const child = spawn(
    process.env.DERP || 'bin/derp',
    miri
      ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'decision']
      : ['test', 'libs/ai', '--filter', 'decision', '--sanitize', '--target-dir', target],
    {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      env: { ...process.env, DERP_EFFECT_DECISION: origin + '/derpl/decisions', DERP_TARGET_DIR: target },
    },
  )
  let output = ''
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      output += chunk
    })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  for (const name of ['decision_custom_model', 'decision_service', 'effect_decision', 'decision_catalog'])
    assert.match(output, new RegExp('^PASS ' + name + '$', 'm'))
  const observed = Object.assign(
    {},
    ...output
      .split('\n')
      .filter((line) => line.startsWith('{"custom"') || line.startsWith('{"retry"') || line.startsWith('{"review"') || line.startsWith('{"catalog"'))
      .map((line) => JSON.parse(line)),
  )
  assert.deepEqual(observed, JSON.parse(JSON.stringify(expected)))
  assert.equal(captures.effect.length, 19)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log(
    'PASS 19 HTTP decisions per SDK, contextual ticket encoding, answer decoding, strict errors and all outcomes, fractional usage, typed providers, failure context, spans, canonical images, retry, typed labels, routing and custom locate',
  )
} finally {
  server.closeAllConnections()
  server.close()
}
