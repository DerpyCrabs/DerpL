import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Effect, Schema, Result } = await import(req.resolve('effect'))
const { Decision, DecisionModel } = await import(req.resolve('effect/ai'))
const instructions = 'inspect'
const definition = Decision.make({
  input: Schema.Struct({ photo: Decision.Image }),
  decisions: {
    score: Decision.rate({ instructions, criteria: ['a','b'] }),
    category: Decision.classify({ instructions, criteria: { a:null, b:null } }),
    present: Decision.probability({ instructions }),
    target: Decision.locate({ instructions, image: 'photo' })
  }
})
const input = { photo: { mediaType:'image/png', data:new Uint8Array([1,2]) } }
const probabilities = { a:0.25, b:0.75 }
const expected = []
const category = v => expected.push(v.label, v.probabilities.b, v.probabilities.a, v.confidence)
for (const reject of [false,true]) {
  const model = await Effect.runPromise(DecisionModel.make({
    supportsImages:true, supportsLocate:true,
    decide: () => Effect.succeed({ usage:{}, answers:{
      category:{ _tag:'Classify', label:'a', probabilities, confidence:0.5 },
      present:{ _tag:'Probability', probability:0.5 },
      score:reject ? { _tag:'Refusal' } : { _tag:'Rate', rating:0.75, probabilities },
      ...reject ? {} : { target:{ _tag:'Locate', box:{ left:0.25, top:0, right:1, bottom:0.75 }, confidence:0.25 } }
    } })
  }))
  if (reject) {
    const { outcomes } = await Effect.runPromise(model.decideSettled(definition, { input }))
    category(outcomes.category.success)
    expected.push(outcomes.present.success.probability)
    for (const field of [outcomes.score,outcomes.target]) {
      assert(Result.isFailure(field))
      expected.push(field.failure.reason,field.failure.description)
    }
  } else {
    const { answers } = await Effect.runPromise(model.decide(definition, { input }))
    category(answers.category)
    const { score, target } = answers
    expected.push(answers.present.probability,score.label,score.rating,score.probabilities.a,score.probabilities.b,
      score.confidence !== undefined,target.box.left,target.box.top,target.box.right,target.box.bottom,target.confidence)
  }
}
const cmd = args.includes('--miri')
  ? ['miri','--test','libs/ai/tests/decision_records.derp',
    ...['ai','http_client','websocket','tls','compress','persistence'].flatMap(lib => ['-I','libs/' + lib])]
  : ['test','libs/ai']
const child = spawnSync(process.env.DERP || 'bin/derp', [...cmd,'--filter','effect_ai_decision_records'], {encoding:'utf8'})
if (child.status !== 0) throw new Error(child.stdout + child.stderr)
assert.match(child.stdout, /^PASS effect_ai_decision_records$/m)
const actual = JSON.parse(child.stdout.split(/\r?\n/).find(line => line.startsWith('[')))
assert.deepEqual(actual, expected)
console.log('PASS typed decision answers and mixed outcomes')
