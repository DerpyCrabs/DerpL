import { Effect, ExecutionPlan, Schedule, Stream } from "effect"

type Equal<X, Y> = [X, Y] extends [Y, X] ? true : false
type Assert<X extends true> = X
type Read = "read"
type Write = "write"
type Input = number | boolean
interface Foreign extends Schedule.Schedule<bigint, Input, boolean, Read> { extra: true }
type Other = Schedule.Schedule<string, number, number, Write>
type I = Assert<Equal<Schedule.Input<Foreign>, Input>>
type O = Assert<Equal<Schedule.Output<Foreign | Other>, bigint | string>>
type E = Assert<Equal<Schedule.Error<Foreign | Other>, boolean | number>>
type R = Assert<Equal<Schedule.Env<Foreign | Other>, Read | Write>>
declare const policy: Foreign | Other
const widened: Schedule.Schedule<bigint | string, number, boolean | number, Read | Write> = policy
// @ts-expect-error The second branch does not accept a boolean.
const input: Schedule.Schedule<bigint | string, Input, boolean | number, Read | Write> = policy
// @ts-expect-error The write requirement cannot disappear.
const requirements: Schedule.Schedule<bigint | string, number, boolean | number, Read> = policy

interface Custom extends Stream.Stream<bigint, boolean, Read> { extra: true }
type Streams = Custom | Stream.Stream<string, number, Write>
type Success = Assert<Equal<Stream.Success<Streams>, bigint | string>>
type Failure = Assert<Equal<Stream.Error<Streams>, boolean | number>>
declare const streams: Streams
const reader: Stream.Stream<bigint | string, boolean | number, Read | Write> = streams
declare const variance: Stream.VarianceStruct<bigint, boolean, Read>
const broad: Stream.VarianceStruct<bigint | string, boolean | number, Read | Write> = variance
// @ts-expect-error The element slot is covariant.
const element: typeof variance._A = broad._A
// @ts-expect-error The failure slot is covariant.
const failure: typeof variance._E = broad._E

type Until = { until: (n: Input) => n is boolean }
type While = { while: (n: Input) => n is number }
type Retry<T extends Effect.Retry.Options<Input>> = Effect.Error<Effect.Retry.Return<Read,Input,string,T>>
type Repeat<T extends Effect.Repeat.Options<Input>> = Effect.Success<Effect.Repeat.Return<Read,string,Input,T>>
type RetryUntil = Assert<Equal<Retry<Until>,boolean>>
type RetryWhile = Assert<Equal<Retry<While>,boolean>>
type RepeatUntil = Assert<Equal<Repeat<Until>,boolean>>
type RepeatWhile = Assert<Equal<Repeat<While>,boolean>>
type Capped = Assert<Equal<Retry<While & { times: number }>,Input>>
type Scheduled = Assert<Equal<Repeat<Until & { schedule: Schedule.Schedule<number> }>,Input>>

type Config<T> = T extends ExecutionPlan.ExecutionPlan<infer C> ? C : never
type Plan<V, I> = ExecutionPlan.ExecutionPlan<{ provides: V, input: I, error: number, requirements: Read }>
type Left = Plan<{ key: number, local: true }, { code: number }>
type Right = Plan<{ key: number, remote: true }, { retry: boolean }>
declare const left: Left, right: Right
const joined = ExecutionPlan.merge(left, right)
type Shape = Assert<Config<typeof joined> extends ExecutionPlan.ConfigBase ? true : false>
type Provides = Assert<Equal<Config<typeof joined>["provides"],{ key: number, local: true, remote: true }>>
type Admitted = Assert<Equal<Config<typeof joined>["input"],{ code: number, retry: boolean }>>
