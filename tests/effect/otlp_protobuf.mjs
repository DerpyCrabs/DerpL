import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect } = await import(req.resolve('effect'))
const S = await import(req.resolve('effect/observability/OtlpSerialization'))
const codec = Effect.runSync(S.OtlpSerialization.pipe(Effect.provide(S.layerProtobuf)))
const pending = new Map(), binary = new Map(), requests = []
const server = createServer(async (req,res)=>{
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const data = Buffer.concat(chunks)
  const signal = req.url.split('/').at(-1)
  const media = req.headers['content-type']
  requests.push([signal,media])
  if (media === 'application/json') {
    pending.set(signal,JSON.parse(data))
    res.writeHead(503).end()
  } else if (media === 'application/x-protobuf' && pending.has(signal)) {
    binary.set(signal,data)
    res.writeHead(200,{'content-type':media}).end()
  } else res.writeHead(503).end()
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
try {
  const cmd = process.argv.includes('--miri') ? ['miri','--test'] : ['test','--sanitize']
  const child = spawn(process.env.DERP || 'bin/derp',[...cmd,'libs/opentelemetry','--filter','otlp_protobuf'],{
    cwd:fileURLToPath(new URL('../..',import.meta.url)),
    env:{...process.env,DERP_EFFECT_PROTOBUF:'http://127.0.0.1:'+server.address().port}
  })
  let output=''
  for (const stream of [child.stdout,child.stderr]) stream.on('data',chunk=>{output+=chunk})
  const [code] = await once(child,'close')
  assert.equal(code,0,output+' '+JSON.stringify(requests))
  assert.match(output,/^PASS otlp_protobuf$/m)
  assert.equal(requests.length,8)
  for(const signal of ['traces','logs','metrics']) {
    const data = pending.get(signal)
    const actual = binary.get(signal)
    const group = Object.values(data)[0][0]
    const scope = (group.scopeSpans ?? group.scopeLogs ?? group.scopeMetrics)[0]
    assert.equal(group.schemaUrl, signal === 'traces' ? 'https://example.test/resource' : undefined)
    assert.equal(scope.schemaUrl, signal === 'traces' ? 'https://example.test/scope' : undefined)
    const resource = Object.values(data)[0][0].resource
    const bytes = resource.attributes.find(entry=>entry.key==='payload').value
    bytes.bytesValue = Uint8Array.from(Buffer.from(bytes.bytesValue,'base64'))
    const expected = Buffer.from(codec[signal](data).body)
    // Metrics take a fresh wall time on each new flush. Match the fixed64
    // field in the reference body, then check every point uses that stamp.
    if (signal === 'metrics') {
      const points = data.resourceMetrics[0].scopeMetrics[0].metrics.flatMap(m=>
        (m.gauge ?? m.histogram ?? m.sum ?? m.summary).dataPoints)
      const stamp = Buffer.alloc(8)
      stamp.writeBigUInt64LE(BigInt(points[0].timeUnixNano))
      const pos = expected.indexOf(stamp)
      assert.ok(pos>0)
      const updated = actual.readBigUInt64LE(pos)
      assert.ok(updated >= stamp.readBigUInt64LE() && updated-stamp.readBigUInt64LE()<60000000000n)
      let count=0
      for(let i=pos;i!==-1;i=expected.indexOf(stamp,i+8)) {
        expected.writeBigUInt64LE(updated,i)
        count++
      }
      assert.equal(count,points.length)
    }
    const at = expected.findIndex((byte,i)=>actual[i]!==byte)
    assert.ok(actual.equals(expected),signal+' offset '+at+' lengths '+actual.length+'/'+expected.length+
      ' got '+actual.subarray(at,at+20).toString('hex')+' expected '+expected.subarray(at,at+20).toString('hex'))
  }
  console.log('PASS OTLP protobuf, pending batch reuse, all three signals, response validation and acknowledgements')
} finally { server.close() }
