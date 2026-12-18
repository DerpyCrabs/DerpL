import { Effect, Result } from "effect"

type Equal<A, B> = [A, B] extends [B, A] ? true : false
type Assert<T extends true> = T
declare const name: Effect.Effect<string, "missing", "names">
declare const score: Effect.Effect<number, "bad", "scores">
const fields = { name, score }
const tuple = [name, name, Effect.succeed(true as boolean), name, score, name] as const
const values = Effect.all(tuple)
const results = Effect.all(tuple, { mode: "result" })
const named = Effect.all(fields, { mode: "result" })
const discarded = Effect.all(fields, { mode: "result", discard: true })
const iterable = Effect.all(new Set([score]), { mode: "result" })
type Name = Result.Result<string, "missing">
type Score = Result.Result<number, "bad">
type Services = "names" | "scores"
type Values = Assert<Equal<typeof values, Effect.Effect<[string, string, boolean, string, number, string], "missing" | "bad", Services>>>
type Results = Assert<Equal<typeof results, Effect.Effect<[Name, Name, Result.Result<boolean, never>, Name, Score, Name], never, Services>>>
type Named = Assert<Equal<typeof named, Effect.Effect<{ name: Name, score: Score }, never, Services>>>
type Discarded = Assert<Equal<typeof discarded, Effect.Effect<void, never, Services>>>
type IterableResults = Assert<Equal<typeof iterable, Effect.Effect<Array<Score>, never, "scores">>>
type Empty = Assert<Equal<Effect.All.Return<readonly [], {}>, Effect.Effect<[], never, never>>>
