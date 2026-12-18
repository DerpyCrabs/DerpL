import { Effect, Layer, Queue, Scope, Stream } from "effect"
import * as R from "effect/reactivity/Reactivity"

declare module "effect/reactivity/Reactivity" {
  interface Keys {
    readonly users: number
    readonly events: never
  }
}

const selected: R.KeysInput = {users:[1, 2]}
const exact: R.KeysInput = ["events"]
// @ts-expect-error unknown name
R.invalidate(["other"])
// @ts-expect-error wrong ID type
R.mutation({users:[true]})
// @ts-expect-error array-only name
R.query({events:[1]})
// @ts-expect-error undeclared record
R.stream({other:[1]})

declare const service: R.Reactivity
const brand: R.TypeId = service[R.TypeId]
const make: Effect.Effect<R.Reactivity> = R.make
const layer: Layer.Layer<R.Reactivity> = R.layer
const dynamic: Effect.Effect<void> = service.invalidate({other:[true]})
const remove: () => void = service.registerUnsafe(["runtime"], () => {})
declare const read: Effect.Effect<number, "failure", Scope.Scope | "db">
const mutated: Effect.Effect<number, "failure", Scope.Scope | "db" | R.Reactivity> = read.pipe(R.mutation(selected))
const batch: typeof read = service.withBatch(service.mutation(["runtime"], read))
const queue: Effect.Effect<Queue.Dequeue<number, "failure">, never, "db" | Scope.Scope | R.Reactivity> = R.query(read, exact)
const values: Stream.Stream<number, "failure", "db" | R.Reactivity> = read.pipe(R.stream(selected))
const direct: Stream.Stream<number, "failure", "db"> = service.stream(["runtime"], read)
