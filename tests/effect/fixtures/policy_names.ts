import { Context, Effect, ExecutionPlan as P, Layer, Metric, Schedule as S, Scope, Sink, Stream } from "effect"

type Equal<X,Y> = [X,Y] extends [Y,X] ? true : false
type Assert<X extends true> = X
type Read = "read"
type Full = Read | "write"
type Input = number | boolean
type Code = { code: number }
type Status = { retry: boolean }
type Primary = {
  provide: Layer.Layer<{ local: true }, "open", "source">
  attempts: 2
  while: (input: Code) => Effect.Effect<boolean, "denied", "gate">
  schedule: S.Schedule<number, Status, "time", "clock">
}
type Backup = { provide: Context.Context<{ remote: true }>, while: (input: { id: string }) => boolean }
declare const a: Primary, b: Backup
const steps: readonly [P.make.Step,P.make.Step] = [a,b]
type Errors = Assert<Equal<P.make.StepError<Primary>, "open" | "denied" | "time">>
type Requirements = Assert<Equal<P.make.StepRequirements<Primary>, "source" | "gate" | "clock">>
type Pure = Assert<Equal<P.make.StepError<Backup> | P.make.StepRequirements<Backup>, never>>
type Both = [Primary,Backup]
type Provided = Assert<Equal<P.make.StepProvides<Both>, { local: true, remote: true }>>
type Admitted = Assert<Equal<P.make.StepInput<Both>, Code & Status & { id: string }>>
const plans = [P.make(a),P.make(b)] as const
type Joint = Assert<Equal<P.make.PlanProvides<typeof plans>, P.make.StepProvides<Both>>>
type Common = Assert<Equal<P.make.PlanInput<typeof plans>, P.make.StepInput<Both>>>
type Alternate = { provide: Context.Context<{}>, while: (input: { id: number } | { manual: boolean }) => boolean }
type Choice = Assert<Equal<P.make.StepInput<[Primary,Alternate]>, Code & Status & ({ id:number } | { manual:boolean })>>
type Single = Assert<Equal<P.make.StepInput<[Primary]>, Code & Status>>
const neutral = { provide: Context.empty() }
const nested = [P.merge(...plans),P.make(neutral)] as const
const combined = P.merge(...nested)
type Nested = Assert<Equal<P.make.PlanInput<typeof nested>, P.make.StepInput<[Primary,Backup,typeof neutral]>>>
type Neutral = Assert<Equal<P.make.StepInput<[typeof neutral]>, unknown>>
const apply = Effect.withExecutionPlan(combined)
apply(Effect.fail({ code:429, retry:true, id:"2", extra:1 }))
// @ts-expect-error The schedule consumes retry even if both predicates are satisfied.
apply(Effect.fail({ code:429, id:"2" }))
// @ts-expect-error The first predicate consumes code.
apply(Effect.fail({ retry:true, id:"2" }))
// @ts-expect-error The nested backup consumes id.
apply(Effect.fail({ code:429, retry:true }))
// @ts-expect-error A field with the same name and the wrong type does not satisfy the backup.
apply(Effect.fail({ code:429, retry:true, id:false }))
// @ts-expect-error A step always provides a context or layer.
const missing: P.make.Step = { attempts: 2 }

declare const schedule: S.Schedule<Input,Input,number,Read>
const scheduleView: S.Schedule.Variance<Input,number,number | string,Full> = schedule
declare const sv: S.Schedule.VarianceStruct<Input,Input,number,Read>
const wider: S.Schedule.VarianceStruct<Input,number,number | string,Full> = sv
// @ts-expect-error Narrowing the output would drop booleans.
const output: S.Schedule.VarianceStruct<number,number,number,Read>["_Out"] = sv._Out
// @ts-expect-error This input cannot accept booleans.
const input: typeof sv._In = wider._In
// @ts-expect-error Failure can include a string.
const error: typeof sv._Error = wider._Error
// @ts-expect-error The additional service is required.
const env: typeof sv._Env = wider._Env

declare const sink: Sink.Sink<number,Input,bigint,number,Read>
const sinkView: Sink.Sink.Variance<Input,number,bigint | boolean,number | string,Full> = sink
declare const v: Sink.Sink.VarianceStruct<number,Input,bigint,number,Read>
const wide: Sink.Sink.VarianceStruct<Input,number,bigint | boolean,number | string,Full> = v
// @ts-expect-error A boolean may be returned.
const result: typeof v._A = wide._A
// @ts-expect-error Only numbers are accepted.
const incoming: typeof v._In = wide._In
// @ts-expect-error A boolean may remain.
const rest: typeof v._L = wide._L
// @ts-expect-error A string may fail.
const failure: typeof v._E = wide._E
// @ts-expect-error The sink can require another service.
const needs: typeof v._R = wide._R
const make: Sink.make.Constructor<number> = Sink.make<number>()
declare const finish: (n: number) => Effect.Effect<number,boolean,Scope.Scope | Read>
const pipeline: Sink.Sink<number,number,never,boolean,Read> =
  make(Stream.map(n => n * 2), Stream.runSum, effect => Effect.flatMap(effect,finish))

type State = Metric.GaugeState<number | bigint>
declare const data: Metric.Metric.Metadata<number,State>
const hooks: Metric.Metric.Hooks<number,State> = data.hooks
const labels: Metric.Metric.Attributes = data.attributes ?? [["host","new"]]
const point: Metric.Metric.SnapshotProto<"Gauge",State> = {
  id: data.id, type: "Gauge", description: data.description, attributes: data.attributes,
  state: hooks.get(Context.empty())
}
const snapshot: Metric.Metric.Snapshot = point
type Kinds = Assert<Equal<Metric.Metric.Snapshot["type"],Metric.Metric.Type>>
