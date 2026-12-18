import { Effect, Exit, Runtime } from "effect"

class Problem extends Error {
  readonly [Runtime.errorExitCode] = 17
  readonly [Runtime.errorReported] = false
}

const teardown: Runtime.Teardown = (exit, onExit) => {
  if (Exit.isSuccess(exit)) onExit(0)
  else Runtime.defaultTeardown(exit, onExit)
}
const main = Runtime.makeRunMain(({ fiber, teardown }) => {
  fiber.addObserver(exit => teardown(exit, code => { const result: number = code }))
})
main(Effect.fail(new Problem()), { teardown })
main({ disableErrorReporting: true })(Effect.succeed(41))
// @ts-expect-error a teardown must accept failure exits too
const successOnly: Runtime.Teardown = (exit: Exit.Success<number, never>, onExit) => onExit(exit.value)
