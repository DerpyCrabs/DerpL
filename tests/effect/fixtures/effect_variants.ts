import { Effect, Unify } from "effect"

type Assert<T extends true> = T
type Equal<A, B> = [A, B] extends [B, A] ? true : false
type Read = Effect.Effect<number, "read", "settings">
type Flag = Effect.Effect<boolean, "flag", "flags">
type Fail = Effect.Effect<never, "read">
type Choice = Read | Flag | Fail
type Combined = Effect.Effect<number | boolean, "read" | "flag", "settings" | "flags">
type TypeSlot = Assert<Equal<Read[typeof Unify.typeSymbol], unknown>>
type Protocol = Assert<Equal<NonNullable<Read[typeof Unify.unifySymbol]>, Effect.EffectUnify<Read>>>
type Ignored = Assert<Equal<keyof NonNullable<Read[typeof Unify.ignoreSymbol]>, never>>
type Method = Effect.EffectUnify<{ [Unify.typeSymbol]: Choice }>["Effect"]
type Applied = Assert<Equal<ReturnType<NonNullable<Method>>, Combined>>
declare const item: Choice | 3 | undefined
const selected = Unify.unify(item)
type Result = Assert<Equal<typeof selected, Combined | 3 | undefined>>
interface Skipped extends Read {
  readonly skip: true
  [Unify.ignoreSymbol]?: { Effect: true }
}
type Untouched = Assert<Equal<Unify.Unify<Skipped>, Skipped>>
