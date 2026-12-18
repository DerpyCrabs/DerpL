import { Array as Arr, Cause, Channel, ChannelSchema as CS, Effect, Exit, Pull as P, Schema, Take } from "effect"

type Equal<X,Y> = [X,Y] extends [Y,X] ? true : false
type Assert<X extends true> = X
type Batch<A> = Arr.NonEmptyReadonlyArray<A>
type Source = P.Pull<number, "read", bigint, "clock">
declare const source: Source
type Success = Assert<Equal<P.Success<Source>,number>>
type Error = Assert<Equal<P.Error<Source>,"read">>
type Leftover = Assert<Equal<P.Leftover<Source>,bigint>>
type Services = Assert<Equal<P.Services<Source>,"clock">>
type Residual = Assert<Equal<P.ExcludeDone<"bad" | Cause.Done<string> | Cause.Done<number>>,"bad">>
type Ordinary = Assert<Equal<P.Leftover<Effect.Effect<1,"read">>,never>>
declare const handle: (n: bigint) => Effect.Effect<boolean,"handler","store">
const caught = P.catchDone(source,handle)
type Catch = Assert<Equal<typeof caught,Effect.Effect<number | boolean,"read" | "handler","clock" | "store">>>
const folded = P.matchEffect(source,{
  onSuccess: n => Effect.succeed(String(n)), onDone: handle,
  onFailure: (cause: Cause.Cause<"read">) => Effect.succeed(cause.reasons.length)
})
type Fold = Assert<Equal<typeof folded,Effect.Effect<string | number | boolean,"handler","clock" | "store">>>
// @ts-expect-error A value-bearing completion cannot pass through a void-only filter.
P.filterDoneVoid(Cause.fail(Cause.Done(1)))
// @ts-expect-error The clock is still required after catching completion.
const missing: Effect.Effect<unknown,unknown,"store"> = caught

const chunk: Take.Take<number,"read",bigint> = [1,2]
const complete: Take.Take<number,"read",bigint> = Exit.succeed(4n)
const failed: Take.Take<number,"read",bigint> = Exit.fail("read")
// @ts-expect-error Empty arrays are not data packets.
const empty: Take.Take<number> = []
declare const packet: Take.Take<number,"read",bigint>
const replay = Take.toPull(packet)
type Replay = Assert<Equal<typeof replay,P.Pull<Batch<number>,"read",bigint>>>

declare const input: Schema.Codec<number,string,"unused","write">
declare const output: Schema.Codec<boolean,bigint,"parse","unused">
type Err = Schema.SchemaError
type Stage<I,O,R> = Channel.Channel<Batch<O>,Err | "up",1,Batch<I>,"up",1,R>
const enc = CS.encode(input)<"up",1>()
const dec = CS.decode(output,{errors:"all"})<"up",1>()
const encU = CS.encodeUnknown(input)<"up",1>()
const decU = CS.decodeUnknown(output,{onExcessProperty:"error"})<"up",1>()
type Encode = Assert<Equal<typeof enc,Stage<number,string,"write">>>
type Decode = Assert<Equal<typeof dec,Stage<bigint,boolean,"parse">>>
type EncodeUnknown = Assert<Equal<typeof encU,Stage<number,unknown,"write">>>
type DecodeUnknown = Assert<Equal<typeof decU,Stage<unknown,boolean,"parse">>>
// @ts-expect-error Unknown output cannot be used as a typed wire batch.
const narrowed: typeof enc = encU
type Mid<I,O> = Channel.Channel<Batch<O>,"transport",2,Batch<I>,"up" | Err,1,"net">
declare const middle: Mid<string,bigint>, erased: Mid<unknown,unknown>
const options = { inputSchema: input, outputSchema: output }
const both = CS.duplex(middle,options)
const bothU = CS.duplexUnknown(options)(erased)
type Both = Channel.Channel<Batch<boolean>,"transport" | Err,2,Batch<number>,"up",1,"write" | "parse" | "net">
type Duplex = Assert<Equal<typeof both,Both>>
type DuplexUnknown = Assert<Equal<typeof bothU,Both>>
