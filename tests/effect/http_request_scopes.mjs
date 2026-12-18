import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Schema:S, Stream, FileSystem, Sink, Layer } = await import(req.resolve('effect'))
const { HttpServer, Multipart, HttpClientRequest } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint:Endpoint, HttpApiBuilder, HttpApiSchema:H, HttpApiTest, HttpApiMiddleware:M } =
  await import(req.resolve('effect/http-api'))

// Supply the two OS operations used by Multipart.toPersisted. The installed
// builder chooses the paths and the request scope controls when they go away.
const dirs = new Set()
const fs = FileSystem.layerNoop({
  makeTempDirectoryScoped: () => E.acquireRelease(E.sync(() => {
    const dir = mkdtempSync(join(tmpdir(),'effect-request-'))
    dirs.add(dir)
    return dir
  }),dir => E.sync(() => {
    rmSync(dir,{recursive:true})
    dirs.delete(dir)
  })),
  sink: path => {
    assert.ok(dirs.has(dirname(path)))
    writeFileSync(path,'',{flag:'wx'})
    return Sink.forEach(chunk => E.sync(() => appendFileSync(path,chunk)))
  }
})
const params = {id:S.Int}
const lines = H.StreamNdjson({schema:S.Int})
// The local client has no fetch adapter to supply FormData's content type.
const media = M.Service()('FormMedia',{requiredForClient:true})
const clientMedia = M.layerClient(media,({request,next}) => next(HttpClientRequest.setHeader(request,'content-type','multipart/form-data')))
const serverMedia = Layer.succeed(media,next => next)
const feed = Endpoint.post('feed','/feed/:id',{
  params,payload:S.Struct({files:Multipart.FilesSchema}).pipe(H.asMultipart()),
  success:H.WithHeaders(lines,{'x-path':S.String}),error:H.Empty(404)
}).middleware(media)
const reject = Endpoint.post('reject','/reject/:id',{
  params,payload:S.Struct({files:Multipart.FilesSchema}).pipe(H.asMultipart()),
  success:S.Int,error:S.Struct({path:S.String}).pipe(H.status(409))
}).middleware(media)
const api = HttpApi.make('Scopes').add(
  HttpApiGroup.make('selected').add(feed,reject),
  HttpApiGroup.make('other').add(
    Endpoint.get('missing','/missing/:id',{params,success:S.Int}),
    Endpoint.post('live','/live/:id',{params,payload:lines,success:S.Int})))
const names = ['../asset.bin','0-asset.bin','asset.bin','..','.','prefix-é'+'x'.repeat(123)+'.txt']
const bytes = name => name === '.' ? Buffer.alloc(0) : Buffer.from([0,255])
const input = id => {
  const payload = new FormData()
  for (const name of names) payload.append('files',new Blob([bytes(name)],{type:'application/octet-stream'}),name)
  return {params:{id},payload}
}
const expected = []
const selected = HttpApiBuilder.group(api,'selected',handlers => handlers.handle('feed',({params:{id},payload}) =>
  E.sync(() => {
    const files = payload.files
    assert.deepEqual(files.map(f => f.name),names)
    for (const f of files) assert.deepEqual(readFileSync(f.path),bytes(f.name))
    const paths = files.map(f => basename(f.path))
    assert.deepEqual(paths,['asset.bin','0-asset.bin','1-asset.bin','file','2-file','x'.repeat(123)+'.txt'])
    if (id === 2) expected.push('live='+dirs.size+' paths='+[...paths.slice(0,-1),Buffer.byteLength(paths.at(-1))].join(','))
    return H.withHeaders({headers:{'x-path':files[0].path},body:Stream.make(id)})
  })).handle('reject',({payload}) => {
    const path = payload.files[0].path
    assert.ok(existsSync(path))
    return E.fail({path})
  }))
let installed = 0
const other = HttpApiBuilder.group(api,'other',handlers => handlers
  .handle('missing',() => E.die('unexpected handler'))
  .handle('live',() => E.sync(() => ++installed)))
const services = Layer.merge(HttpServer.layerServices,fs)
await E.runPromise(E.scoped(E.gen(function* () {
  const client = yield* HttpApiTest.groups(api,['selected'])
  const one = yield* client.selected.feed(input(1))
  const two = yield* client.selected.feed(input(2))
  const path = response => response.headers['x-path']
  assert.notEqual(path(one),path(two))
  assert.ok(existsSync(path(one)) && existsSync(path(two)))
  const stubs = []
  for (const name of ['missing','live']) {
    const exit = yield* E.exit(client.other[name]({params:{id:3},payload:Stream.make(42)}))
    const reason = exit.cause.reasons[0]
    assert.equal(reason._tag,'Die')
    assert.equal(reason.defect.message,'Unhandled endpoint: '+name)
    stubs.push(name)
  }
  assert.equal(installed,0)
  expected.push('stub='+stubs.join(','))
  const closed = []
  for (const response of [two,one]) {
    const items = Array.from(yield* Stream.runCollect(response.body))
    assert.equal(items.length,1)
    assert.ok(!existsSync(dirname(path(response))))
    if (response === two) assert.ok(existsSync(path(one)))
    closed.push(items[0])
  }
  expected.push('closed='+closed.join(','))
  const payload = new FormData()
  payload.append('files',new Blob([bytes('discard.bin')],{type:'application/octet-stream'}),'discard.bin')
  const refusal = yield* E.flip(client.selected.reject({params:{id:4},payload}))
  assert.equal(basename(refusal.path),'discard.bin')
  assert.ok(!existsSync(dirname(refusal.path)))
  expected.push('rejected=closed')
  const unread = yield* client.selected.feed(input(3))
  assert.ok(existsSync(path(unread)))
}).pipe(E.provide([selected.pipe(Layer.provide(serverMedia)),other,services,clientMedia,serverMedia]))))
assert.equal(dirs.size,0)
expected.push('unread=closed')

const libs = ['http_api','http_server','http_client','tls','compress','websocket'].flatMap(lib => ['-I','libs/'+lib])
const output = execFileSync(process.env.DERP || 'bin/derp',[
  'miri','--test',...libs,'libs/http_api/tests/request_scopes.derp','--filter','http_request_scopes'
],{cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',stdio:['ignore','pipe','inherit']})
assert.match(output,/^PASS http_request_scopes$/m)
assert.deepEqual(output.trim().split('\n').slice(0,expected.length),expected)
console.log('PASS http_request_scopes',expected)
