import { Channel, Sink, Unify } from "effect"

type Equal<A, B> = [A, B] extends [B, A] ? true : false
type Assert<T extends true> = T
type A = { left: number }
type B = { right: bigint }
type L = Channel.Channel<number, "e1", "d1", A, { code: number }, { count: number }, "First">
type R = Channel.Channel<bigint, "e2", "d2", B, { fatal: boolean }, { end: boolean }, "Second">
declare const left: L
declare const right: R
declare const first: boolean
const channel = Unify.unify(first ? left : right)
type Combined = Channel.Channel<number | bigint, "e1" | "e2", "d1" | "d2", A & B,
  { code: number } & { fatal: boolean }, { count: number } & { end: boolean }, "First" | "Second">
type ChannelChoice = Assert<Equal<typeof channel, Combined>>
const widened: Combined = left
// @ts-expect-error The input element must also satisfy the right branch.
const wrong: Channel.Channel<number | bigint, "e1" | "e2", "d1" | "d2", A, never, never, "First" | "Second"> = channel

declare const next: Channel.Channel<bigint, "e2", "d2", number, "e1", "d1", "Second">
const piped = Channel.pipeTo(left, next)
type Piped = Assert<Equal<typeof piped,
  Channel.Channel<bigint, "e2", "d2", A, { code: number }, { count: number }, "First" | "Second">>>
// @ts-expect-error The downstream stage independently needs Second.
const missing: Channel.Channel<bigint, "e2", "d2", A, { code: number }, { count: number }, "First"> = piped

declare const head: Sink.Sink<number, A, string, "read", "First">
declare const owned: Sink.Sink<bigint, B, boolean, "parse", "Second">
const sink = Unify.unify(first ? head : owned)
type SinkChoice = Assert<Equal<typeof sink, Sink.Sink<number | bigint, A & B, string | boolean, "read" | "parse", "First" | "Second">>>
// @ts-expect-error The consumer might receive a boolean leftover.
const suffix: Sink.Sink<number | bigint, A & B, string, "read" | "parse", "First" | "Second"> = sink
