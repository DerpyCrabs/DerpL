import { Cause, Effect as E, Exit, Fiber, Result, Schedule } from "effect"

type Same<A, B> = [A, B] extends [B, A] ? true : false
type Check<T extends true> = T

type A = E.Effect<number, "A", "first">
type B = E.Effect<string, "B", "second">
type Row = { a: A, b: B }
type Both = "first" | "second"
type Results = { a: Result.Result<number, "A">, b: Result.Result<string, "B"> }
type Jobs = Check<E.All.ObjectValues<Row> extends E.All.EffectAny ? true : false>
type Keys = Check<Same<E.All.ObjectValues<Row>, A | B>>
type Options = { discard: true, mode: "result" }
type Discard = Check<E.All.IsDiscard<Options>>
type Capture = Check<E.All.IsResult<Options>>
type Values = Check<Same<E.All.ReturnTuple<readonly [A, B], false>, E.Effect<[number, string], "A" | "B", Both>>>
type Named = Check<Same<E.All.ReturnObject<Row, false, true>, E.Effect<Results, never, Both>>>
type Iter = Check<Same<E.All.ReturnIterable<Set<A>, false, true>, E.Effect<Array<Results["a"]>, never, "first">>>
type Combined = Check<Same<E.All.Return<Row, Options>, E.Effect<void, never, Both>>>

type API = {
  (...args: E.Effectify.ArgsWithCallback<[number, string], "read" | null, number | undefined>): void
  (name: string, callback: E.Effectify.Callback<"write" | null, unknown>): void
}
type Errors = Check<Same<E.Effectify.EffectifyError<API>, "read" | "write">>
type Present = Check<Same<E.Effectify.WithoutNull<number | null | undefined>, number>>
type Unit = Check<Same<E.Effectify.WithoutNull<unknown>, void>>
declare const run: E.Effectify.Effectify<API, "mapped">
const read: E.Effect<number, "mapped"> = run(1, "read")
const write: E.Effect<void, "mapped"> = run("write")
// @ts-expect-error The numeric overload also needs the second argument.
run(1)

declare const op: A
function* body(n: number): E.fn.Return<number, "A", "first"> { return (yield* op) + n }
const traced: E.fn.Traced = E.fn("add")
const untraced: E.fn.Untraced = E.fnUntraced
const t: A = traced(body)(1)
const u: A = untraced(body)(1)
const g: A = E.gen(function* (): E.gen.Return<number, "A", "first"> { return yield* op })

type Policy = {
  schedule: Schedule.Schedule<string, number, "schedule", "time">
  times: 2
  while: (n: number) => E.Effect<boolean, "while", "read">
  until: (n: number) => E.Effect<boolean, "until", "write">
}
type Guards = "schedule" | "while" | "until"
type Requirements = "input" | "time" | "read" | "write"
type Admit = Check<Policy extends E.Repeat.Options<number> & E.Retry.Options<number> ? true : false>
type Repeat = Check<Same<E.Repeat.Return<"input", "err", number, Policy>, E.Effect<number, "err" | Guards, Requirements>>>
type Retry = Check<Same<E.Retry.Return<"input", number, string, Policy>, E.Effect<string, number | Guards, Requirements>>>

type Fail = Check<Same<Cause.Cause.Error<Cause.Cause<number> | Cause.Cause<boolean>>, number | boolean>>
// Die and Interrupt contribute unknown to this distributive conditional in 4.2.1.
type Reason = Check<Same<Cause.Reason.Error<Cause.Reason<string>>, unknown>>
type Narrow = Check<Same<Cause.Reason.Error<Cause.Fail<string>>, string>>
type End = Cause.Done<number> | Cause.Done<boolean> | "failure"
type Completion = Check<Same<Cause.Done.Extract<End>, number | boolean>>
type Only = Check<Same<Cause.Done.Only<End>, Cause.Done<number> | Cause.Done<boolean>>>
const reason: Cause.Cause.ReasonProto<"Fail"> = Cause.makeFailReason(1)
const failed: Exit.Exit.Proto<number, string> = Exit.fail("bad")
const success: Exit.Exit.Proto<number, string> = Exit.succeed(1)
const program: E.Effect<number, string> = failed
declare const fiber: Fiber.Fiber<1, "fail">
const cache: Fiber.Fiber.Cache = fiber.cache
declare const narrow: Fiber.Fiber.Variance<1, "fail">
const wide: Fiber.Fiber.Variance<number, string> = narrow
// @ts-expect-error Success widens only in the output direction.
const a: typeof narrow._A = wide._A
// @ts-expect-error Failure widens only in the output direction.
const e: typeof narrow._E = wide._E
