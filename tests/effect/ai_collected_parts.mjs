export function summarize(answer) {
  return {
    collected: answer.text, reason: answer.finishReason, input: answer.usage.inputTokens.total,
    output: answer.usage.outputTokens.total,
    calls: answer.toolCalls.map(({ id, name, params }) => ({ id, name, params })),
    results: answer.toolResults.map((item) => ({
      id: item.id, name: item.name, failed: item.isFailure, result: item.encodedResult,
      ...item.modelOutput ? { visible: item.modelOutput[0].text } : {},
    })),
    order: answer.content.flatMap((p) => {
      switch (p.type) {
        case 'tool-call': return [p.id]
        case 'tool-result': return ['result', p.id]
        case 'tool-approval-request': return ['approve', p.toolCallId]
        case 'text': return [p.text]
        case 'finish': return ['finish']
        default: return []
      }
    }),
  }
}
