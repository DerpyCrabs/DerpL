import { Schema } from "effect"
import { Activity, Workflow } from "effect/workflow"

type Equal<A, B> = [A, B] extends [B, A] ? true : false
type Assert<T extends true> = T
type Payload = Schema.Struct<{
  id: typeof Schema.Int
  units: Schema.Codec<number, number, "InputReader", "InputWriter">
}>
type Value = Schema.Codec<number, string, "ValueReader", "ValueWriter">
type Failure = Schema.Codec<number, string, "ErrorReader", "ErrorWriter">
type Price = Workflow.Workflow<"Price", Payload, Value, Failure>
declare const price: Price
declare const quote: Activity.Activity<Value, Failure, "Calculator">
const workflows: ReadonlyArray<Workflow.Any> = [price]
declare const erased: Workflow.AnyWithProps
const execute: Workflow.AnyWithProps["execute"] = erased.execute
const resume: Workflow.AnyWithProps["resume"] = erased.resume
// @ts-expect-error Effect 4.2.1's erased options allow detached without discard.
const wider: Workflow.AnyWithProps = price
const actions: ReadonlyArray<Activity.Any & Activity.AnyWithProps> = [quote]
const fields: Workflow.AnyStructSchema = workflows[0].payloadSchema
const value: Schema.Top = actions[0].successSchema
const error: Schema.Top = actions[0].errorSchema
type Projected = Assert<Equal<Workflow.PayloadSchema<Price>, Payload>>
type Client = Assert<Equal<Workflow.RequirementsClient<Price>, "InputWriter" | "ValueReader" | "ErrorReader">>
type Handler = Assert<Equal<Workflow.RequirementsHandler<Price>, Workflow.RequirementsClient<Price> |
  "InputReader" | "ValueWriter" | "ErrorWriter">>
declare const execution: Workflow.Execution<"Price">
const tag: "Price" = execution._tag
// @ts-expect-error A different workflow cannot supply this execution.
const wrong: Workflow.Execution<"Other"> = execution
// @ts-expect-error A tag on its own does not witness an execution.
const forged: Workflow.Execution<"Price"> = { _tag: "Price" }
