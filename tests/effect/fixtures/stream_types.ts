import { HKT, Stream, Unify } from "effect"

type Equal<A, B> = [A, B] extends [B, A] ? true : false
type Assert<T extends true> = T
type Read<A> = HKT.Kind<Stream.StreamTypeLambda, never, "Small" | "Big", boolean | bigint, A>
declare const first: boolean
declare const left: Stream.Stream<number, boolean, "Small">
declare const right: Stream.Stream<bigint, bigint, "Big">
const choice = Unify.unify(first ? left : right)
type Combined = Assert<Equal<typeof choice, Read<number | bigint>>>
const widened: Read<number | bigint> = left
// @ts-expect-error The Big service must also be available.
const missing: Stream.Stream<number | bigint, boolean | bigint, "Small"> = choice
// @ts-expect-error The error position is independent from the element.
const wrong: Stream.Stream<number | bigint, boolean, "Small" | "Big"> = choice
