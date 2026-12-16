// Differential oracle for the installed Effect SDK and the actual OpenAI HTTP adapter.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find((arg) => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const load = (name) => import(req.resolve(name))
const { Effect, Layer, Redacted, Result, Schema } = await load('effect')
const { Decision, DecisionModel } = await load('effect/ai')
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
      answers = [risk, { type: 'refusal', name: 'risk' }, risk, urgent]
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
  urgent: Decision.probability({ instructions: 'urgent?', criteria: { false: 'later', true: 'now' } }),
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
      Object.entries(r.outcomes).map(([k, v]) => [k, Result.isSuccess(v) ? v.success : v.failure.reason]),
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
await Effect.runPromise(
  Effect.gen(function* () {
    const model = yield* DecisionModel.make({
      supportsImages: true,
      supportsLocate: true,
      decide: ({ state, images }) => {
        assert.equal(images.length, 2)
        assert.deepEqual(images[0].path, ['photos', 0])
        assert.equal(state.photos[1], images[0].reference)
        assert.equal(state.photos[0], images[0].reference)
        return Effect.succeed({
          id: 'a',
          modelId: 'v1',
          metadata: { cost: 4 },
          usage: { inputTokens: 8, outputTokens: 3 },
          answers: {
            target: { _tag: 'Locate', box: { left: 0.1, top: 0.2, right: 1, bottom: 0.7 }, confidence: 0.6 },
            crossed: { _tag: 'Locate', box: { left: 0.8, top: 0, right: 0.1, bottom: 1 } },
            missingDist: { _tag: 'Classify', label: 'a' },
            invalid: { _tag: 'Classify', label: 'unknown' },
            tie: { _tag: 'Rate', rating: 0.5, probabilities: { a: 0.5, b: 0.5 } },
            wrong: { _tag: 'Rate', rating: 1 },
            p: { _tag: 'Probability', probability: 0.5 },
            winner: { _tag: 'Classify', label: 'b', confidence: 0.8, probabilities: { a: 0.7, b: 0.3 } },
            off: { _tag: 'Classify', label: 'a', probabilities: { a: 0.74, b: 0.25 } },
          },
        })
      },
    })
    const classify = Decision.classify({ instructions: 'find', criteria: { a: null, b: null } })
    const p = Decision.probability({ instructions: 'find' })
    const def = Decision.make({
      input: images,
      decisions: {
        target,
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
    yield* expectError(model.decide(def, { input: screen }), 'InvalidOutputError')
    yield* expectError(
      model.decide(
        Decision.make({
          input: images,
          decisions: { target: Decision.locate({ image: 'photos[2]', instructions: 'find' }) },
        }),
        { input: screen },
      ),
      'InvalidUserInputError',
    )
  }),
)
assert.throws(() => Decision.make({ input: Schema.String, decisions: {} }))
assert.throws(() => Decision.classify({ criteria: { only: null }, instructions: 'choose' }))
assert.throws(() => Decision.rate({ criteria: ['same', 'same'], instructions: 'rate' }))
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
      const tools = { increment: ({ x }) => x + 1 }
      if (action.probabilities[action.label] >= 0.6) expected.toolResult = tools[action.label]({ x: 2 })
      expected.refuse = summarize(yield* settled(text, { input: 'refuse' }))
      yield* expectError(strict(text, { input: 'refuse' }), 'ContentPolicyError')
      for (const input of ['veto', 'bad', 'drift', 'zero', 'wrong', 'unknown', 'confidence', 'missing'])
        expected[input] = summarize(yield* settled(text, { input }))
      yield* expectError(strict(text, { input: 'bad' }), 'InvalidOutputError')
      const malformed = yield* Effect.flip(settled(text, { input: 'malformed' }))
      assert.equal(malformed.reason._tag, 'InvalidResponseError')
      expected.images = summarize(yield* strict(Decision.make({ input: images, decisions }), { input: screen }))
      yield* expectError(
        strict(Decision.make({ input: Decision.Image, decisions }), {
          input: { mediaType: 'image/png', data: new URL('https://example.invalid/a.png') },
        }),
        'InvalidUserInputError',
      )
      yield* expectError(strict(view, { input: screen }), 'InvalidUserInputError')
    }).pipe(Effect.provide(layer)),
  )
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
  for (const name of ['decision_custom_model', 'effect_decision'])
    assert.match(output, new RegExp('^PASS ' + name + '$', 'm'))
  const observed = Object.assign(
    {},
    ...output
      .split('\n')
      .filter((line) => line.startsWith('{"custom"') || line.startsWith('{"retry"'))
      .map((line) => JSON.parse(line)),
  )
  assert.deepEqual(observed, JSON.parse(JSON.stringify(expected)))
  assert.equal(captures.effect.length, 15)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log(
    'PASS 15 decision requests per SDK, strict + settled, refused and invalid outputs, retry, multimodal deduplication, classification tool route and custom locate',
  )
} finally {
  server.closeAllConnections()
  server.close()
}
