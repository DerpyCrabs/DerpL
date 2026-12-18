import { Effect as E, Layer, ManagedRuntime as M } from "effect"

type Same<A, B> = [A, B] extends [B, A] ? true : false
type Check<T extends true> = T
declare const layer: Layer.Layer<"counter", 7>
const runtime = M.make(layer)
type Services = Check<Same<M.ManagedRuntime.Services<typeof runtime>, "counter">>
type Failure = Check<Same<M.ManagedRuntime.Error<typeof runtime>, 7>>
declare const action: E.Effect<number, -3, "counter">
const result: Promise<import("effect").Exit.Exit<number, 7 | -3>> = runtime.runPromiseExit(action)
declare const open: Layer.Layer<"counter", 7, "missing">
// @ts-expect-error a managed layer must supply its own dependencies
M.make(open)
