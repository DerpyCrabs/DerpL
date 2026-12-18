import { Context, Effect, HKT, Unify } from "effect"

class Price extends Context.Service<Price, number>()("kind/price") {}
class Rate extends Context.Service<Rate, number>()("kind/rate") {}
type Apply<F extends HKT.TypeLambda, In, R, E, A> = HKT.Kind<F, In, R, E, A>
type Equal<A, B> = [A, B] extends [B, A] ? true : false
type Assert<T extends true> = T
type Read = Apply<Effect.EffectTypeLambda, string, Price, "P" | "R", number>
type Scale = Apply<Effect.EffectTypeLambda, never, Rate, "P" | "R", number>
declare const read: Read
declare const scale: Scale
declare const left: boolean
const selected = Unify.unify(left ? read : scale)
const checked = Effect.satisfiesServicesType<Price | Rate | "extra">()(selected)
type Same = Assert<Equal<typeof checked, Effect.Effect<number, "P" | "R", Price | Rate>>>
type Success = Assert<Equal<Effect.Success<typeof checked>, number>>
type Failure = Assert<Equal<Effect.Error<typeof checked>, "P" | "R">>
type Services = Assert<Equal<Effect.Services<typeof checked>, Price | Rate>>
type ServiceSuccess = Assert<Equal<Effect.Success<typeof Price>, number>>
type ServiceError = Assert<Equal<Effect.Error<typeof Price>, never>>
type Unused = Assert<Equal<Read, Apply<Effect.EffectTypeLambda, boolean, Price, "P" | "R", number>>>
// @ts-expect-error The available services are inferred from the reader alone.
Effect.satisfiesServicesType<Effect.Services<typeof read>>()(scale)
