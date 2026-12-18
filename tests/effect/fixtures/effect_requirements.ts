import { Effect, HKT, Unify } from "effect"

type Read = Effect.Effect<number, "price", "Price">
type Scale = Effect.Effect<bigint, "rate", "Rate">
type Pricing<A> = HKT.Kind<Effect.EffectTypeLambda, never, "Price" | "Rate", "price" | "rate", A>
declare const read: Read
declare const scale: Scale
declare const left: boolean

const choice = Unify.unify(left ? read : scale)
const dependent = Effect.flatMap(read, () => scale)
const zipped = Effect.zip(read, scale)
const checked = Effect.satisfiesServicesType<"Price" | "Rate" | "Audit">()(read)

type Equal<A, B> = [A, B] extends [B, A] ? true : false
type Assert<T extends true> = T
type Choice = Assert<Equal<typeof choice, Pricing<number | bigint>>>
type Dependent = Assert<Equal<typeof dependent, Pricing<bigint>>>
type Zipped = Assert<Equal<typeof zipped, Pricing<[number, bigint]>>>
type Unchanged = Assert<Equal<typeof checked, Read>>

// @ts-expect-error The selected branch can require Rate.
Effect.satisfiesServicesType<"Price">()(choice)
// @ts-expect-error The continuation requires Rate.
Effect.satisfiesServicesType<"Price">()(dependent)
// @ts-expect-error The right computation requires Rate.
Effect.satisfiesServicesType<"Price">()(zipped)

type Issues =
  | { _tag: "Service", reason: { _tag: "Busy" } | { _tag: "Gone" }, id: number }
  | { _tag: "Transport", reason: { _tag: "Timeout" } }
  | { _tag: "Local", reason: number }
  | { _tag: "Other", detail: { _tag: "Busy" } }
  | { _tag: "Missing" }
type Nested = Assert<Equal<Effect.TagsWithReason<Issues>, "Service" | "Transport">>
type Untagged = Assert<Equal<Effect.TagsWithReason<number>, never>>
