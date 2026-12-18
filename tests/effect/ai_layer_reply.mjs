import assert from 'node:assert/strict'

export function layerReply(res, provider, model, prompt, data, path) {
  const usage = { input_tokens: 7, output_tokens: 4 }
  if (prompt === 'stream') {
    assert.ok(data.stream || path.join('/').endsWith(':streamGenerateContent?alt=sse'))
    const item = { type: 'message', id: 'msg_0', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', annotations: [], text: 'ok' }] }
    const events = provider === 'openai' ? [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: 'ok' },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { object: 'response', status: 'completed', created_at: 1700000000,
        id: 'resp_1', model, output: [item], usage: { ...usage, total_tokens: 11,
          input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } }
    ].map((event, sequence_number) => ({ ...event, sequence_number })) : provider === 'anthropic' ? [
      { type: 'message_start', message: { id: 'msg_1', role: 'assistant', type: 'message', content: [], model, usage,
        stop_reason: null, stop_sequence: null } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } },
      { type: 'message_stop' }
    ] : [{ modelVersion: model, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'ok' }] },
      finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 4, totalTokenCount: 11 } }]
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const event of events) {
      if (provider === 'anthropic') res.write('event: ' + event.type + '\n')
      res.write('data: ' + JSON.stringify(event) + '\n\n')
    }
    return res.end()
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  if (provider === 'openai') return res.end(JSON.stringify({
    object: 'response', status: 'completed', created_at: 1700000000, id: 'resp_1', model,
    output: [{ type: 'message', id: 'msg_0', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', annotations: [], text: 'ok' }] }],
    usage: { ...usage, total_tokens: 11, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } }
  }))
  if (provider === 'google') return res.end(JSON.stringify({ modelVersion: model,
    candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 4, totalTokenCount: 11 } }))
  res.end(JSON.stringify({ id: 'msg_1', role: 'assistant', type: 'message', content: [{ type: 'text', text: 'ok' }], model, usage,
    stop_reason: 'end_turn', stop_sequence: null }))
}
