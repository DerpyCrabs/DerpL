import { Cause, Context, Effect, Fiber } from "effect"

class Input extends Context.Service<Input, number>()("Input") {}
class Offset extends Context.Service<Offset, number>()("Offset") {}
class Extra extends Context.Service<Extra, boolean>()("Extra") {}
class Rejected { constructor(readonly code: number) {} }
type Equal<A, B> = [A, B] extends [B, A] ? true : false
type Assert<T extends true> = T

const source = Effect.gen(function* () {
  const input = yield* Input
  const offset = yield* Offset
  return yield* Effect.tryPromise({
    try: () => Promise.resolve(input),
    catch: () => new Rejected(offset)
  })
})
type Success = Assert<Equal<Effect.Success<typeof source>, number>>
type Failure = Assert<Equal<Effect.Error<typeof source>, Rejected>>
type Services = Assert<Equal<Effect.Services<typeof source>, Input | Offset>>
const variance: Effect.Variance<number, Rejected, Input | Offset> = source[Effect.TypeId]
const widened: Effect.Variance<number | boolean, Rejected | string, Input | Offset | Extra> = variance
const task: Effect.Effect<number | boolean, Rejected | string, Input | Offset | Extra> = source
// @ts-expect-error The mapper still needs Offset.
Effect.satisfiesServicesType<Input>()(source)
// @ts-expect-error A possibly boolean success cannot be narrowed to number.
const narrow: Effect.Effect<number, Rejected | string, Input | Offset | Extra> = task
const plain = Effect.promise(() => Promise.resolve(1))
type NoFailure = Assert<Equal<Effect.Error<typeof plain>, never>>
declare const failure: Cause.AsyncFiberError
const thrown = Effect.gen(function* () { return yield* failure })
type OwnedFailure = Assert<Equal<Effect.Error<typeof thrown>, Cause.AsyncFiberError>>
type NoSuccess = Assert<Equal<Effect.Success<typeof thrown>, never>>
declare const reader: Fiber.Fiber<boolean, string>
declare const writer: Fiber.Fiber<number, number>
const interrupted: Effect.Effect<void> = Fiber.interruptAll([reader, writer])
