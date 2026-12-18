// Link specific upstream test declarations to DerpL scenarios. This check
// reads the pinned Git objects and local test text. It never runs tests.
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const revision = '97bb35b0d030a3423dd7ddb3517adfe7a1e4592b'
const checkout = resolve(process.argv[2] ?? resolve(root, 'target/effect-source-4.2.1'))
const ts = createRequire(resolve(root, 'target/effect-reference/package.json'))('typescript')
const dir = resolve(root, 'tests/effect/upstream')
const cases = new Map()
const files = new Set()
const git = (...args) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' })
if (git('rev-parse', 'HEAD').trim() !== revision) throw Error('Expected the effect@4.2.1 checkout')

function collect(source, pending = false) {
  if (files.has(source)) return
  if (!/^[\w./-]+\.ts$/.test(source) || source.includes('..') || !source.includes('/test/')) throw Error(source)
  if (!pending) files.add(source)
  const path = 'packages/' + source
  const text = git('show', revision + ':' + path)
  const file = ts.createSourceFile(source, text, ts.ScriptTarget.Latest, true)
  if (file.parseDiagnostics.length) throw Error('Parse error in ' + path)
  function visit(node) {
    if (ts.isCallExpression(node) && node.arguments.length >= 2) {
      // it.effect.each(data)(title, body) counts once, as does a declaration
      // inside a loop. Exclude it.layer and suite setup callbacks.
      const callee = ts.isCallExpression(node.expression) ? node.expression.expression : node.expression
      const title = node.arguments[0]
      if (/^(it|test)(\.(effect|live|each|prop|skipIf|runIf|skip|only|fails|flaky|concurrent|scoped))*$/.test(callee.getText(file))
          && (callee.getText(file).startsWith("it") || ts.isStringLiteralLike(title) || ts.isTemplateExpression(title))) {
        const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1
        const key = source + ':' + line
        if (cases.has(key)) throw Error('Ambiguous test line ' + key)
        cases.set(key, { source, line, title: ts.isStringLiteralLike(title) ? title.text : title.getText(file), status: pending ? 'unreviewed' : 'unmapped',
          url: 'https://github.com/Effect-TS/effect/blob/' + revision + '/' + path + '#L' + line })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
}

// Keep the initial review set independent of the existence of its ledgers.
// Deleting a mapping file must leave the corresponding tests visible.
const required = [
  'Cache', 'ScopedCache', 'persistence/CircuitBreaker', 'persistence/RateLimiter',
  'Clock', 'LogLevel', 'Cause', 'Exit', 'ManagedRuntime', 'Resource', 'Scope', 'LayerRef',
  'TxQueue', 'TxDeferred', 'TxPubSub', 'TxSubscriptionRef', 'sql/Statement', 'sql/SqlError', 'sql/SqlSchema',
  'observability/OtlpCompression', 'observability/OtlpConfig', 'observability/OtlpEnvHeaders',
  'observability/OtlpExporter', 'Channel', 'Deferred', 'ExecutionPlan', 'Fiber', 'PartitionedSemaphore', 'PubSub', 'Queue',
  'Latch', 'Layer', 'LayerMap', 'RcMap', 'RcRef', 'ScopedRef',
  'ai/Tool', 'ai/ToolRepresentation', 'httpapi/HttpApi', 'httpapi/HttpApiBuilder', 'httpapi/HttpApiEndpoint',
  'FiberHandle', 'FiberMap', 'FiberSet', 'FiberSetRuntimePropagation', 'Pool',
  'Ref', 'SynchronizedRef', 'SynchronizedRef.modifySomeEffect', 'SubscriptionRef',
  'RequestResolver', 'Schedule', 'Semaphore', 'Sink', 'TxSemaphore', 'ai/Chat', 'ai/EmbeddingModel',
  'persistence/PersistedQueue', 'rpc/RpcClient', 'rpc/RpcServer', 'sql/SqlClient',
  'sql/SqlResolver', 'workflow/DurableQueue', 'workflow/WorkflowEngine'
]
for (const name of required) collect('effect/test/' + name + '.test.ts')
for (const name of ['PersistedCache', 'PersistedQueue', 'RateLimiter', 'CircuitBreaker', 'CircuitBreakerRedis']) collect('effect/test/persistence/' + name + 'Test.ts')

const local = new Map()
for (const name of readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
  for (const row of JSON.parse(readFileSync(resolve(dir, name), 'utf8'))) {
    collect(row.source)
    const key = row.source + ':' + row.line
    const item = cases.get(key)
    if (!item || item.status !== 'unmapped') throw Error('Unknown or duplicate test ' + key)
    if (!['ported', 'partial', 'open'].includes(row.status) || !row.note?.trim() ||
        !Array.isArray(row.evidence) || (row.status !== 'open' && !row.evidence.length)) throw Error('Incomplete mapping ' + key)
    for (const location of row.evidence) {
      const split = location.indexOf('#')
      const file = location.slice(0, split)
      const marker = location.slice(split + 1)
      if (split <= 0 || !marker || !/^(tests|libs)\//.test(file) || file.includes('..')) throw Error(location)
      if (!local.has(file)) local.set(file, readFileSync(resolve(root, file), 'utf8'))
      if (!local.get(file).includes(marker)) throw Error('Stale evidence ' + key + ' ' + location)
    }
    Object.assign(item, { status: row.status, evidence: row.evidence, note: row.note, manifest: name })
  }
}
// Inventory untouched test files separately. The API scope selects candidates,
// never evidence. Shared test definitions count once, independently of how many
// drivers import them. Google 0.16 has a different release and repository.
const modules = new Set()
const review = resolve(root, 'tests/effect/coverage')
for (const name of readdirSync(review).filter(f => f.endsWith('.json'))) {
  for (const row of JSON.parse(readFileSync(resolve(review, name), 'utf8'))) {
    for (const key of row.api) modules.add(key.split('#')[0])
  }
}
const related = new Set([
  'EffectEager', 'EffectKeepAlive', 'FiberSetRuntimePropagation', 'ai/LanguageModelTrackerLifecycle',
  'CauseMapAnnotations', 'Migrator', 'StackCapture', 'http-api/HttpApiProblemDetails',
  'observability/OtlpCompression', 'observability/OtlpConfig', 'observability/OtlpEnvHeaders',
  'persistence/BackingPersistence', 'persistence/CircuitBreakerRedis', 'persistence/PersistedQueueSql',
  'persistence/SqlCleanup'
])
const candidates = git('ls-tree', '-r', '--name-only', revision, '--', 'packages').trim().split('\n')
  .filter(path => /^packages\/(effect|ai\/(openai|anthropic)|sql\/(pg|sqlite-node))\/test\/.*(\.test|Test)\.ts$/.test(path))
  .map(path => path.slice('packages/'.length))
  .filter(path => {
    const [pkg, stem] = path.split('/test/')
    const name = stem.replace(/(\.test|Test)\.ts$/, '').split('.')[0].replace(/^httpapi\//, 'http-api/')
    if (pkg === 'effect') {
      return modules.has('effect/' + name) || related.has(name) ||
        (name.endsWith('Representation') && modules.has('effect/' + name.slice(0, -14)))
    }
    if (pkg.startsWith('ai/')) return modules.has('@effect/' + pkg.replace('/', '-') + '/' + name)
    return /^(Client|KeyValueStore|Persistence|PersistedQueue|Pg[A-Z]\w*|Resolver|SqlErrorClassification|SqliteMigrator|SqlModelServices|StartupParameters)$/.test(name)
  })
const unreviewedFiles = []
const helperFiles = []
for (const source of candidates) {
  if (files.has(source)) continue
  const before = cases.size
  collect(source, true)
  if (cases.size === before) helperFiles.push(source)
  else unreviewedFiles.push(source)
}

const counts = { ported: 0, partial: 0, open: 0, unmapped: 0 }
const all = [...cases.values()].sort((a,b) => a.source.localeCompare(b.source) || a.line - b.line)
const tests = all.filter(test => files.has(test.source))
const unreviewed = all.filter(test => !files.has(test.source))
for (const item of tests) {
  counts[item.status]++
  if (item.status === 'unmapped') console.error(item.source, item.line, item.title)
}
const output = resolve(root, 'target/effect-upstream.json')
writeFileSync(output, JSON.stringify({ revision, files: [...files].sort(), counts, tests, helperFiles, unreviewedFiles, unreviewed }, null, 2) + '\n')
console.log('Selected upstream files', files.size, 'test declarations', tests.length, counts)
console.log('Other matching upstream files', unreviewedFiles.length, 'direct declarations awaiting review', unreviewed.length)
console.log('Matching files without direct declarations', helperFiles.length)
console.log('Checked source links only. No tests executed.', output)
if (counts.unmapped) process.exitCode = 1
