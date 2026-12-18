import { Context, Data, Effect, Effectable } from "effect"

class Denied extends Data.TaggedError("Denied")<{ id: number, attempt: number }> {}
class Missing extends Data.TaggedError("Missing")<{}> {}
class Rate extends Context.Service<Rate, number>()("Rate") {}
class Lookup extends Effectable.Class<number, Denied, Rate> {
  asEffect() {
    return Effect.flatMap(Rate, n => n ? Effect.succeed(n) : new Denied({ id: 7, attempt: 2 }))
  }
}

const read = Effect.gen(function*() {
  const price = yield* new Lookup()
  if (price === 1) return yield* new Denied({ id: price, attempt: 1 })
  return price
})
const checked = Effect.satisfiesSuccessType<string | number>()(
  Effect.satisfiesErrorType<Missing | Denied>()(read))
type Equal<A, B> = [A, B] extends [B, A] ? true : false
type Assert<T extends true> = T
type Success = Assert<Equal<Effect.Success<typeof checked>, number>>
type Error = Assert<Equal<Effect.Error<typeof checked>, Denied>>
type Services = Assert<Equal<Effect.Services<typeof checked>, Rate>>
type Preserved = Assert<Equal<typeof checked, typeof read>>
declare const either: Effect.Effect<number | string, Denied | Missing>
Effect.satisfiesSuccessType<string | boolean | number>()(either)
Effect.satisfiesErrorType<Missing | Denied>()(either)
// @ts-expect-error The number alternative still exists.
Effect.satisfiesSuccessType<string>()(either)
// @ts-expect-error The missing alternative still exists.
Effect.satisfiesErrorType<Denied>()(either)
// @ts-expect-error Yielding the custom lookup requires its service.
Effect.satisfiesServicesType<never>()(checked)
