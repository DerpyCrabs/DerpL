// Used by the incremental differential so a single filtered DerpL run
// covers provider hooks, mutable prompt identities and the HTTP adapter.
export async function identityTrace({ Effect, Option, Schema }, { Prompt, ResponseIdTracker }) {
  const tracker = await Effect.runPromise(ResponseIdTracker.make)
  const output = []
  const probe = (prompt) => {
    const prepared = tracker.prepareUnsafe(prompt)
    if (Option.isNone(prepared)) output.push('tracker-miss')
    else output.push(prepared.value.previousResponseId, 'suffix-' + prepared.value.prompt.content.length)
  }
  const assistant = (text) => Prompt.makeMessage('assistant', {
    content: [Prompt.makePart('text', { text })]
  })
  const seed = Prompt.fromMessages([Prompt.makeMessage('system', { content: 'base' }), ...Prompt.make('one').content])
  let branch = Prompt.fromMessages([...seed.content, assistant('answer'), ...Prompt.make('two').content])
  probe(branch)
  tracker.markParts(seed.content, 'id-old')
  tracker.markParts(seed.content.slice(1), 'id-one')
  tracker.markParts(branch.content.slice(2, 3), 'id-ignored')
  probe(branch)
  branch = Prompt.concat(branch, Prompt.make('three'))
  probe(branch)
  probe(Schema.decodeUnknownSync(Prompt.Prompt)(JSON.parse(JSON.stringify(branch))))
  probe(branch)
  tracker.markParts(seed.content.slice(1), 'id-partial')
  probe(branch)
  tracker.markParts(branch.content, 'id-two')
  branch = Prompt.fromMessages([...branch.content, assistant('later')])
  probe(branch)
  branch = Prompt.concat(branch, Prompt.make('four'))
  probe(branch)
  for (let i = 0; i < 128; i++) tracker.markParts(branch.content.slice(0, 5), i === 127 ? 'id-final' : 'prior')
  probe(branch)
  tracker.clearUnsafe()
  probe(branch)
  const repeated = Prompt.concat(seed, seed)
  tracker.markParts(repeated.content, 'id-repeated')
  const complete = Prompt.fromMessages([...repeated.content, assistant('next'), ...Prompt.make('end').content])
  probe(complete)
  probe(seed)
  probe(complete)
  return output
}

export async function providerTrace({ Effect, Stream }, { AiError, Chat, LanguageModel, ResponseIdTracker }) {
  const output = []
  const finish = { type: 'finish', reason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } }
  const rejection = AiError.make({ module: 'test', method: 'generateText', reason: new AiError.InvalidRequestError({}) })
  const meta = (id) => ({ type: 'response-metadata', modelId: 'native', id })
  let turn = 0
  function enter(options) {
    output.push(options.previousResponseId ?? (options.incrementalFallback ? 'tracker-retry' : 'tracker-full'))
    if (options.previousResponseId && options.incrementalPrompt?.content.length !== 1) throw Error('unexpected suffix')
    return options.previousResponseId !== undefined
  }
  const model = await Effect.runPromise(LanguageModel.make({
    generateText: (options) => {
      if (enter(options) && turn === 1) return Effect.fail(rejection)
      const id = ['id-seed', 'id-after-open', '', 'id-last', 'id-fresh'][turn++]
      return Effect.succeed([meta(id), { type: 'text', text: 'ok' }, finish])
    },
    streamText: (options) => {
      if (enter(options)) return Stream.concat(Stream.make(meta('discard')), Stream.fail(rejection))
      turn++
      return Stream.make(meta('id-after-read'), { type: 'text-start', id: 'a' },
        { type: 'text-delta', id: 'a', delta: 'ok' }, { type: 'text-end', id: 'a' }, finish)
    }
  }))
  const chat = await Effect.runPromise(Chat.empty)
  for (const prompts of [['start', 'follow-open', 'follow-read', 'follow-last'], ['follow-last']]) {
    const tracker = await Effect.runPromise(ResponseIdTracker.make)
    for (const prompt of prompts) {
      const result = prompt === 'follow-read' ? Stream.runDrain(chat.streamText({ prompt })) : chat.generateText({ prompt })
      await Effect.runPromise(result.pipe(
        Effect.provideService(LanguageModel.LanguageModel, model),
        Effect.provideService(ResponseIdTracker.ResponseIdTracker, tracker)))
    }
  }
  return output
}
