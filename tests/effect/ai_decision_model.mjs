// Effect 4.2.1 packages/effect/test/ai/DecisionModel.test.ts
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Effect, Schema, Result } = await import(req.resolve('effect'))
const { Decision, DecisionModel, AiError } = await import(req.resolve('effect/ai'))
const run = Effect.runPromise
const Ticket = Schema.Struct({ subject: Schema.String, priority: Schema.FiniteFromString })
const decisions = {
  department: Decision.classify({
    instructions: 'Which team should handle this',
    criteria: { billing: 'payments', technical: 'bugs', sales: 'pricing' }
  }),
  frustration: Decision.rate({ instructions: 'How frustrated', criteria: ['calm', 'frustrated', 'angry'] }),
  urgent: Decision.probability({
    instructions: 'The message is time-sensitive', criteria: { false: 'No time pressure', true: 'Needs action now' }
  })
}
const definition = Decision.make({ input: Ticket, decisions })
assert.equal(definition.input, Ticket)
assert.equal(definition.decisions, decisions)
assert.deepEqual(Object.keys(definition.decisions), ['department', 'frustration', 'urgent'])
assert.deepEqual(Object.values(definition.decisions).map(q => q._tag), ['Classify', 'Rate', 'Probability'])
const criteria = { false: '', true: 'Needs action now' }
const urgent = Decision.probability({ instructions: 'Is urgent', criteria })
assert.equal(urgent.criteria, criteria)
assert.equal(urgent.instructions, 'Is urgent')

const records = []
const response = {
  id: 'decision-1', modelId: 'provider/model-2026', metadata: { provider: { cost: 0.002 } },
  usage: { inputTokens: 12, outputTokens: 3 },
  answers: {
    department: {
      _tag: 'Classify', label: 'billing', probabilities: { billing: 0.8, technical: 0.15, sales: 0.05 }, confidence: 0.8
    },
    frustration: {
      _tag: 'Rate', rating: 1.4, probabilities: { calm: 0.1, frustrated: 0.5, angry: 0.4 }, confidence: 0.5
    },
    urgent: { _tag: 'Probability', probability: 0.9 }
  }
}
let calls = 0
const model = await run(DecisionModel.make({
  decide: options => {
    calls++
    assert.equal(options.decisions, decisions)
    assert.equal(options.images, undefined)
    records.push(options.state)
    return Effect.succeed(response)
  }
}))
const ticket = { input: { subject: 'Card was charged twice', priority: 3 } }
const direct = await run(model.decide(definition, ticket))
assert.equal(calls, 1)
assert.equal(direct.answers.department.label, 'billing')
assert.equal(direct.answers.urgent.probability, 0.9)
records.push(direct)
const { outcomes, ...rest } = await run(model.decideSettled(definition, ticket))
const answers = Object.fromEntries(Object.entries(outcomes).map(([name, result]) => {
  assert(Result.isSuccess(result))
  return [name, result.success]
}))
records.push({ answers, ...rest })
records.push(await run(Effect.provideService(DecisionModel.decide(definition, ticket), DecisionModel.DecisionModel, model)))
const nested = Decision.make({
  input: Schema.Struct({
    amount: Schema.BigInt, createdAt: Schema.Date, priority: Schema.FiniteFromString, values: Schema.Array(Schema.BigInt)
  }), decisions
})
for (const input of [
  { amount: 42n, createdAt: new Date('2026-01-01T00:00:00.000Z'), priority: 3, values: [1n, 2n] },
  { amount: -123456789012345678901234567890n, createdAt: new Date('2026-01-01T00:00:00.123Z'), priority: -3.5,
    values: [1n, 18446744073709551616n] }
]) await run(model.decide(nested, { input }))
const optional = Decision.make({ input: Schema.Struct({ note: Schema.optional(Schema.String) }), decisions })
for (const input of [{}, { note: undefined }, { note: '' }]) await run(model.decide(optional, { input }))
assert.deepEqual(records.slice(-3), [{}, { note: null }, { note: '' }])
assert.equal(calls, 8)
const declared = Decision.make({ input: Schema.declare(value => value instanceof Date), decisions })
for (const method of ['decide', 'decideSettled']) {
  const result = await run(Effect.result(model[method](declared, { input: new Date('2026-01-01') })))
  assert(Result.isFailure(result))
  assert(AiError.isAiError(result.failure))
  assert.equal(result.failure.reason._tag, 'InvalidUserInputError')
  assert.equal(result.failure.method, method)
  assert.equal(calls, 8)
}

const keys = []
for (const key of ['__proto__', 'constructor', 'toString']) {
  const def = Decision.make({
    input: Schema.String,
    decisions: {
      intensity: Decision.rate({ instructions: 'How intense', criteria: ['low', key, 'high'] }),
      [key]: Decision.probability({ instructions: 'Needs action now', criteria: { false: 'No', true: 'Yes' } }),
      category: Decision.classify({
        instructions: 'Choose a category', criteria: { [key]: 'Special category', ordinary: 'Ordinary category' }
      })
    }
  })
  const provider = await run(DecisionModel.make({
    decide: () => Effect.succeed({ usage: {}, answers: {
      [key]: { _tag: 'Probability', probability: 0.75 },
      category: { _tag: 'Classify', label: key, probabilities: { [key]: 0.75, ordinary: 0.25 } },
      intensity: { _tag: 'Rate', rating: 1.1, probabilities: { low: 0.1, [key]: 0.7, high: 0.2 } }
    } })
  }))
  const { answers } = await run(provider.decide(def, { input: 'Help' }))
  for (const record of [answers, answers.intensity.probabilities, answers.category.probabilities]) {
    assert.equal(Object.getPrototypeOf(record), null)
    assert(Object.hasOwn(record, key))
    assert(Object.getOwnPropertyDescriptor(record, key).enumerable)
  }
  keys.push(answers)
}

const cmd = args.includes('--miri')
  ? ['miri', '--test', 'libs/ai/tests/decision_model.derp',
    ...['ai','http_client','websocket','tls','compress','persistence','sql','sqlite','postgres'].flatMap(lib => ['-I', 'libs/' + lib])]
  : ['test', 'libs/ai']
const child = spawnSync(process.env.DERP || 'bin/derp', [...cmd, '--filter', 'upstream_decision_'], { encoding: 'utf8' })
if (child.error) throw child.error
if (child.status !== 0) throw new Error(child.stdout + child.stderr)
const observed = new Map()
let lines = []
for (const line of child.stdout.split(/\r?\n/)) {
  if (line.startsWith('{')) lines.push(JSON.parse(line))
  if (line.startsWith('PASS ')) {
    observed.set(line.slice(5), lines)
    lines = []
  }
}
for (const name of ['definition', 'string_state', 'encoding_rejections', 'optional_input', 'nested_input']) {
  assert(observed.has('upstream_decision_' + name), name)
}
assert.deepEqual(observed.get('upstream_decision_callback'), JSON.parse(JSON.stringify(records)))
const actual = observed.get('upstream_decision_special_keys')
assert.deepEqual(actual, JSON.parse(JSON.stringify(keys)))
for (const [i, expected] of keys.entries()) {
  assert.deepEqual(Object.keys(actual[i]), Object.keys(expected))
  for (const kind of ['intensity', 'category']) {
    assert.deepEqual(Object.keys(actual[i][kind].probabilities), Object.keys(expected[kind].probabilities))
  }
}
console.log('PASS DecisionModel schemas, callbacks, metadata and special keys')
